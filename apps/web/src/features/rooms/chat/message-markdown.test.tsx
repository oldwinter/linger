import type { ComponentType } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MessageMarkdown,
  setChatLinkContextMenuLoaderForTest,
} from "./message-markdown";
import type { ChatLinkContextMenuProps } from "./chat-link-context-menu";
import type { TeamHubMessageSegment } from "@/features/teamhub/teamhub-types";

afterEach(() => {
  setChatLinkContextMenuLoaderForTest(null);
});

const calendar = {
  id: "calendar",
  name: "Calendar",
  source: "local" as const,
  enabled: true,
  installed: true,
  status: "ready" as const,
  allowed_env: [],
  configured_env_keys: [],
  models: [],
  fingerprint: "a".repeat(64),
  skills: [{ name: "calendar", description: "Calendar access" }],
  authorization_origins: ["https://login.example.org"],
};
const computer = {
  computer_id: "comp_1",
  daemon_version: "0.80.0",
  display_name: "Work Mac",
  status: "online" as const,
  active_operations: 0,
  upgrade_required: false,
  runtimes: [],
  workspace_grants: [],
  local_plugins: [calendar],
};

describe("Message Markdown", () => {
  it("uses the same presentation class for Human and Agent messages", () => {
    const { container } = render(
      <>
        <MessageMarkdown authorKind="human" body="Human message" />
        <MessageMarkdown authorKind="agent" body="Agent message" />
      </>,
    );

    const messages = [...container.querySelectorAll(".message-markdown")];
    expect(messages).toHaveLength(2);
    expect(messages[0]).toHaveClass("message-markdown");
    expect(messages[1]).toHaveClass("message-markdown");
    expect(messages[0]).not.toHaveClass("agent-reply-markdown");
  });

  it("preserves Human soft line breaks alongside inline Markdown", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="human"
        body={"First line\n**Second line**\nThird line"}
      />,
    );
    expect(container.querySelectorAll("br")).toHaveLength(2);
    expect(container.querySelector("p")).not.toHaveClass("whitespace-pre-wrap");
    expect(container.querySelector("p")?.textContent).toBe(
      "First line\nSecond line\nThird line",
    );
    expect(screen.getByText("Second line").tagName).toBe("STRONG");
  });

  it.each(["first  \nsecond", "first\\\nsecond"])(
    "preserves a single Human hard break: %s",
    (body) => {
      const { container } = render(
        <MessageMarkdown authorKind="human" body={body} />,
      );
      expect(container.querySelectorAll("br")).toHaveLength(1);
      expect(container.querySelector("p")).not.toHaveClass(
        "whitespace-pre-wrap",
      );
    },
  );

  it("shows unavailable source labels for legacy Agent citations and keeps code and links", () => {
    const marker = "\uE200cite\uE202turn3search9\uE201";
    const multiple = "\uE200cite\uE202turn0search0\uE202turn0search3\uE201";
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={`**Orbit-Agent** ${marker}\n\n[Source](https://example.com) ${multiple}\n\nSyntax: \`${marker}\`\n\n~~~text\n${marker}\n~~~`}
      />,
    );
    expect(screen.getAllByText("Source link unavailable")).toHaveLength(2);
    for (const label of screen.getAllByText("Source link unavailable")) {
      expect(label).toHaveClass("text-app-muted");
    }
    expect(screen.getByRole("link", { name: "Source" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
    expect(container.querySelector("strong")).toHaveTextContent("Orbit-Agent");
    expect(container.querySelectorAll("code")).toHaveLength(2);
    for (const code of container.querySelectorAll("code"))
      expect(code).toHaveTextContent(marker);
    expect(container.textContent?.split(marker)).toHaveLength(3);
  });

  it("does not rewrite literal citations in Human messages", () => {
    const marker = "\uE200cite\uE202turn2view1\uE201";
    const { container } = render(
      <MessageMarkdown authorKind="human" body={marker} />,
    );
    expect(container).toHaveTextContent(marker);
    expect(
      screen.queryByText("Source link unavailable"),
    ).not.toBeInTheDocument();
  });

  it("keeps structured Actor and Document references next to legacy citations actionable", () => {
    const onOpenActor = vi.fn();
    const onOpenDocument = vi.fn();
    const document = {
      type: "document" as const,
      content: "#Plan",
      document_id: "plan",
    };
    const segments: TeamHubMessageSegment[] = [
      { type: "text", content: "Source。\uE200cite\uE202turn2view0\uE201" },
      {
        type: "reference",
        content: "@Alice",
        target: "alice",
        target_type: "user",
      },
      { type: "text", content: " see #Plan" },
    ];
    render(
      <MessageMarkdown
        authorKind="agent"
        body={segments.map((segment) => segment.content).join("")}
        segments={segments}
        documentReferences={[document]}
        onOpenActor={onOpenActor}
        onOpenDocument={onOpenDocument}
      />,
    );
    expect(screen.getByText("Source link unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "@Alice" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Plan" }));
    expect(onOpenActor).toHaveBeenCalledWith("alice");
    expect(onOpenDocument).toHaveBeenCalledWith(document);
  });

  it("updates reference actions and titles while the Markdown body stays unchanged", () => {
    const segments: TeamHubMessageSegment[] = [
      {
        type: "reference",
        content: "@Alice",
        target: "alice",
        target_type: "user",
      },
      { type: "text", content: " read #Plan" },
    ];
    const documents = [
      { type: "document" as const, content: "#Plan", document_id: "plan" },
    ];
    const oldActor = vi.fn();
    const nextActor = vi.fn();
    const oldDocument = vi.fn();
    const nextDocument = vi.fn();
    const view = render(
      <MessageMarkdown
        authorKind="human"
        body="@Alice read #Plan"
        segments={segments}
        documentReferences={documents}
        documentTitles={{ plan: "Old title" }}
        onOpenActor={oldActor}
        onOpenDocument={oldDocument}
      />,
    );
    view.rerender(
      <MessageMarkdown
        authorKind="human"
        body="@Alice read #Plan"
        segments={segments}
        documentReferences={documents}
        documentTitles={{ plan: "New title" }}
        onOpenActor={nextActor}
        onOpenDocument={nextDocument}
      />,
    );
    expect(screen.getByText("New title")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "@Alice" }));
    fireEvent.click(screen.getByRole("button", { name: "Open New title" }));
    expect(nextActor).toHaveBeenCalledWith("alice");
    expect(nextDocument).toHaveBeenCalledWith(documents[0]);
    expect(oldActor).not.toHaveBeenCalled();
    expect(oldDocument).not.toHaveBeenCalled();
  });

  it("keeps rendered Markdown elements when a re-render carries equal content", () => {
    const body =
      "@Alice see [docs](https://example.com)\n\n```js\nconst a = 1;\n```";
    const segments = (): TeamHubMessageSegment[] => [
      {
        type: "reference",
        content: "@Alice",
        target: "alice",
        target_type: "user",
      },
      {
        type: "text",
        content: " see [docs](https://example.com)\n\n```js\nconst a = 1;\n```",
      },
    ];
    const view = render(
      <MessageMarkdown
        authorKind="agent"
        body={body}
        segments={segments()}
        mentions={[]}
      />,
    );
    const pre = view.container.querySelector("pre");
    const link = screen.getByRole("link", { name: "docs" });
    expect(pre).not.toBeNull();
    // A new message elsewhere re-renders this one with fresh but equal arrays.
    view.rerender(
      <MessageMarkdown
        authorKind="agent"
        body={body}
        segments={segments()}
        mentions={[]}
      />,
    );
    expect(view.container.querySelector("pre")).toBe(pre);
    expect(screen.getByRole("link", { name: "docs" })).toBe(link);
  });

  it("keeps literal text that resembles an internal mention token unchanged", () => {
    render(
      <MessageMarkdown
        authorKind="agent"
        body="LINGERMENTION0END lu"
        segments={[
          { type: "text", content: "LINGERMENTION0END " },
          {
            type: "reference",
            content: "lu",
            target: "actor-lu",
            target_type: "user",
          },
        ]}
        onOpenActor={vi.fn()}
      />,
    );
    expect(screen.getByText(/LINGERMENTION0END/)).toHaveTextContent(
      "LINGERMENTION0END @lu",
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("renders only the structured occurrence of an Agent reference without an at prefix", () => {
    const onOpenActor = vi.fn();
    const segments: TeamHubMessageSegment[] = [
      { type: "text", content: "lu has reviewed the list. Please check, " },
      {
        type: "reference",
        content: "lu",
        target: "actor-lu",
        target_type: "user",
      },
      { type: "text", content: ". The word blue stays plain." },
    ];
    render(
      <MessageMarkdown
        authorKind="agent"
        body={segments.map((segment) => segment.content).join("")}
        segments={segments}
        onOpenActor={onOpenActor}
      />,
    );

    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "@lu" }));
    expect(onOpenActor).toHaveBeenCalledWith("actor-lu");
    expect(screen.getByText(/lu has reviewed the list/)).toHaveTextContent(
      "lu has reviewed the list. Please check, @lu. The word blue stays plain.",
    );
  });

  it.each(["\n", "\r\n", "\u2028", "\u2029"])(
    "renders body-sized references as Markdown instead of a mention (%j)",
    (lineBreak) => {
      const content = `**Review**${lineBreak}${lineBreak}Keep the original text.`;
      const segments: TeamHubMessageSegment[] = [
        {
          type: "reference",
          content,
          target: "actor-review",
          target_type: "agent",
        },
        { type: "text", content: "\n\nReviewed by " },
        {
          type: "reference",
          content: "@Alex Doe",
          target: "actor-lu",
          target_type: "user",
        },
      ];
      const originalSegments = structuredClone(segments);
      const onOpenActor = vi.fn();
      const { container } = render(
        <MessageMarkdown
          authorKind="agent"
          body={segments.map((segment) => segment.content).join("")}
          segments={segments}
          onOpenActor={onOpenActor}
        />,
      );

      expect(screen.getByText("Review").tagName).toBe("STRONG");
      expect(container).toHaveTextContent("Keep the original text.");
      expect(container).not.toHaveTextContent("**Review**");
      expect(screen.getAllByRole("button")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "@Alex Doe" }));
      expect(onOpenActor).toHaveBeenCalledWith("actor-lu");
      expect(segments).toEqual(originalSegments);
    },
  );

  it("renders overlong single-line reference content in full without an invented at prefix", () => {
    const content = "**Review** " + "original evidence ".repeat(20) + "End.";
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={content}
        segments={[
          {
            type: "reference",
            content,
            target: "actor-review",
            target_type: "agent",
          },
        ]}
        onOpenActor={vi.fn()}
      />,
    );

    expect(screen.getByText("Review").tagName).toBe("STRONG");
    expect(container.textContent).toBe(content.replaceAll("**", ""));
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector("mark")).toBeNull();
  });

  it("keeps maximum-length Unicode Actor names actionable", () => {
    const content = "@" + "🧑".repeat(120);
    const onOpenActor = vi.fn();
    render(
      <MessageMarkdown
        authorKind="agent"
        body={content}
        segments={[
          {
            type: "reference",
            content,
            target: "actor-review",
            target_type: "agent",
          },
        ]}
        onOpenActor={onOpenActor}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: content }));
    expect(onOpenActor).toHaveBeenCalledWith("actor-review");
  });

  it("retains the Markdown safety boundary for malformed references", () => {
    const content =
      "**Review**\n\n[unsafe](javascript:alert(1))\n\n<script>window.evil = true</script>";
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={content}
        segments={[
          {
            type: "reference",
            content,
            target: "actor-review",
            target_type: "agent",
          },
        ]}
      />,
    );
    expect(screen.getByText("Review").tagName).toBe("STRONG");
    expect(screen.getByText("unsafe").closest("a")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container).not.toHaveTextContent("window.evil");
  });

  it("keeps duplicate and renamed mention labels bound to their own Actor IDs", () => {
    const onOpenActor = vi.fn();
    const segments: TeamHubMessageSegment[] = [
      {
        type: "reference",
        content: "@Reviewer",
        target: "actor-first",
        target_type: "user",
      },
      { type: "text", content: " and " },
      {
        type: "reference",
        content: "@Reviewer",
        target: "actor-second",
        target_type: "agent",
      },
    ];
    render(
      <MessageMarkdown
        authorKind="agent"
        body="@Reviewer and @Reviewer"
        segments={segments}
        mentions={[
          {
            display_name: "Renamed reviewer",
            id: "actor-first",
            kind: "human",
            tenant_id: "tenant-1",
          },
        ]}
        onOpenActor={onOpenActor}
      />,
    );

    const buttons = screen.getAllByRole("button", { name: "@Reviewer" });
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(onOpenActor.mock.calls).toEqual([["actor-first"], ["actor-second"]]);
  });

  it("preserves Markdown formatting and leaves references inside code and external links inert", () => {
    const segments: TeamHubMessageSegment[] = [
      { type: "text", content: "**" },
      {
        type: "reference",
        content: "Reviewer [one]",
        target: "actor-review",
        target_type: "agent",
      },
      { type: "text", content: "** and `" },
      {
        type: "reference",
        content: "lu",
        target: "actor-lu",
        target_type: "user",
      },
      { type: "text", content: "` or [" },
      {
        type: "reference",
        content: "lu",
        target: "actor-lu",
        target_type: "user",
      },
      { type: "text", content: "](https://example.com)." },
    ];
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={segments.map((segment) => segment.content).join("")}
        segments={segments}
        onOpenActor={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "@Reviewer [one]" }).closest("strong"),
    ).not.toBeNull();
    expect(container.querySelector("code")).toHaveTextContent("lu");
    expect(screen.getByRole("link", { name: "lu" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("renders the Human subset without authored HTML or unsafe URLs", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="human"
        body={
          "**Decision**\n\n- keep the Room\n- ship `safely`\n\n[unsafe](javascript:alert(1))\n\n<script>window.evil = true</script>"
        }
      />,
    );

    expect(screen.getByText("Decision").tagName).toBe("STRONG");
    expect(screen.getByText("keep the Room").closest("li")).not.toBeNull();
    expect(screen.getByText("safely").tagName).toBe("CODE");
    expect(screen.getByText("unsafe").closest("a")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container).not.toHaveTextContent("window.evil");
  });

  it("renders Agent GFM tables and structured Mentions", () => {
    const onOpenActor = vi.fn();
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"@Codex\n\n| Item | State |\n| --- | --- |\n| V0 | Ready |"}
        mentions={[
          {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: "tenant-northstar",
          },
        ]}
        onOpenActor={onOpenActor}
      />,
    );

    // An Agent mention shows its avatar and name, not "@Codex".
    const mention = screen.getByRole("button", { name: "@Codex" });
    expect(mention).toHaveClass("agent-mention");
    expect(mention.querySelector('[role="img"]')).not.toBeNull();
    expect(mention).not.toHaveTextContent("@");
    fireEvent.click(mention);
    expect(onOpenActor).toHaveBeenCalledWith("actor-codex");
    expect(screen.getByRole("table")).toBeVisible();
    expect(
      container.querySelector(".tiptap-table-scroll-viewport"),
    ).not.toBeNull();
    expect(screen.getByRole("cell", { name: "Ready" })).toBeVisible();
    expect(container.querySelector('a[href^="linger-actor:"]')).toBeNull();
  });

  it("normalizes a streamed Agent heading that omitted the marker space", () => {
    render(
      <MessageMarkdown authorKind="agent" body={"##6. Launch plan\n\nReady"} />,
    );

    expect(
      screen.getByRole("heading", { name: "6. Launch plan" }).tagName,
    ).toBe("H2");
  });

  it.each(["#1 top priority", "#tag not a heading"])(
    "keeps a single # before text as prose: %s",
    (body) => {
      render(<MessageMarkdown authorKind="agent" body={body} />);
      expect(screen.queryByRole("heading")).toBeNull();
      expect(screen.getByText(body).tagName).toBe("P");
    },
  );

  it.each([
    ["**けつろん：**なおった", "けつろん："],
    ["**100%**かんりょう", "100%"],
    ["1. **はいけい：**ユーザーのこえ", "はいけい："],
    ['けつろんは**"OK"**。', '"OK"'],
    ["**Done** in English", "Done"],
  ])(
    "renders CJK-adjacent emphasis for Agent and Human messages: %s",
    (body, strong) => {
      for (const authorKind of ["agent", "human"] as const) {
        const { container, unmount } = render(
          <MessageMarkdown authorKind={authorKind} body={body} />,
        );
        expect(container.querySelector("strong")?.textContent).toBe(strong);
        expect(container).not.toHaveTextContent("**");
        unmount();
      }
    },
  );

  it("keeps Agent single line breaks while tables still render", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"First line\nSecond line\n\n| A | B |\n| - | - |\n| 1 | 2 |"}
      />,
    );
    expect(container.querySelector("p")?.querySelectorAll("br")).toHaveLength(
      1,
    );
    expect(screen.getByRole("cell", { name: "2" })).toBeVisible();
  });

  it.each([
    "Forecast 13~23℃, takes 1~2 hours",
    "Range 1~2 and 3~4 stay literal",
    "~approx~",
  ])(
    "keeps single-tilde text out of strikethrough for Agent and Human messages: %s",
    (body) => {
      for (const authorKind of ["agent", "human"] as const) {
        const { container, unmount } = render(
          <MessageMarkdown authorKind={authorKind} body={body} />,
        );
        expect(container.querySelector("del")).toBeNull();
        expect(container.querySelector("p")?.textContent).toBe(body);
        unmount();
      }
    },
  );

  it("renders double-tilde GFM strikethrough alongside single-tilde ranges in Agent messages", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body="Keep 13~23℃ and 1~2 hours, drop ~~deprecated~~."
      />,
    );

    const deleted = container.querySelectorAll("del");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toHaveTextContent("deprecated");
    expect(container.querySelector("p")?.textContent).toBe(
      "Keep 13~23℃ and 1~2 hours, drop deprecated.",
    );
  });

  it("separates adjacent mention references whose whitespace the sender dropped", () => {
    const segments: TeamHubMessageSegment[] = [
      { type: "text", content: "See " },
      {
        type: "reference",
        content: "Alice",
        target: "actor-alice",
        target_type: "user",
      },
      {
        type: "reference",
        content: "Bob",
        target: "actor-bob",
        target_type: "agent",
      },
    ];
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={segments.map((segment) => segment.content).join("")}
        segments={segments}
        onOpenActor={vi.fn()}
      />,
    );
    expect(container.querySelector("p")?.textContent).toBe("See @Alice @Bob");
  });

  it("only links the selected Document segment alongside identical literals", () => {
    const doc = {
      type: "document" as const,
      document_id: "doc",
      content: "@plan",
      presentation: "inline" as const,
    };
    const segments: TeamHubMessageSegment[] = [
      { type: "text", content: "email@plan @plan (" },
      doc,
      { type: "text", content: ") @planner" },
    ];
    const { container } = render(
      <MessageMarkdown
        authorKind="human"
        segments={segments}
        body="email@plan @plan (@plan) @planner"
        documentReferences={[doc]}
        onOpenDocument={vi.fn()}
      />,
    );
    expect(
      container.querySelectorAll('[data-reference-kind="document"]'),
    ).toHaveLength(1);
    expect(container.querySelector("p")?.firstChild?.textContent).toBe(
      "email@plan @plan (",
    );
  });

  it("renders a structured Document mention with its authorized display title", () => {
    const onOpenDocument = vi.fn();
    const document = {
      content: "@Launch_plan_md",
      document_id: "document-plan",
      type: "document" as const,
    };
    render(
      <MessageMarkdown
        authorKind="human"
        body="Review @Launch_plan_md"
        documentReferences={[document]}
        documentTitles={{ "document-plan": "Launch plan.md" }}
        onOpenDocument={onOpenDocument}
      />,
    );

    const reference = screen.getByRole("button", {
      name: "Open Launch plan.md",
    });
    expect(reference).toHaveTextContent("Launch plan.md");
    expect(reference).toHaveAttribute("title", "Launch plan.md");
    expect(reference).not.toHaveTextContent("@Launch_plan_md");
    expect(reference.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    fireEvent.click(reference);
    expect(onOpenDocument).toHaveBeenCalledWith(document);
  });

  it("keeps the original Document token when no title is available", () => {
    const document = {
      content: "@Launch_plan_md",
      document_id: "document-plan",
      type: "document" as const,
    };
    render(
      <MessageMarkdown
        authorKind="human"
        body="Review @Launch_plan_md"
        documentReferences={[document]}
        readOnlyReferences
      />,
    );

    const reference = screen
      .getByText("@Launch_plan_md")
      .closest('[data-reference-kind="document"]');
    expect(reference?.querySelector("svg")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps Agent local files as text while preserving external links", () => {
    render(
      <MessageMarkdown
        authorKind="agent"
        body={
          "[Open local HTML](./playground/review.html) and [read the source](https://example.com/review)"
        }
      />,
    );

    expect(screen.getByText("Open local HTML").closest("a")).toBeNull();
    expect(
      screen.getByRole("link", { name: "read the source" }),
    ).toHaveAttribute("href", "https://example.com/review");
  });

  it("ignores MCP actions outside the owner's active DM or for another Computer", () => {
    const body = `[Restricted](/mcp/comp_1/calendar/cal/${calendar.fingerprint} "linger:connect")`;
    render(
      <>
        <MessageMarkdown authorKind="agent" body={body} />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={{ ...computer, computer_id: "other" }}
        />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={{ ...computer, status: "offline" }}
        />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={computer}
          variant="activity-output"
        />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={computer}
          readOnlyReferences
        />
        <MessageMarkdown
          authorKind="human"
          body={body}
          authorizationComputer={computer}
        />
      </>,
    );
    expect(screen.getAllByText("Restricted")).toHaveLength(6);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the real authorization host and leaves login to the external browser", () => {
    const onOpenUrl = vi.fn();
    const url = "https://login.example.org/verify?user_code=example&lang=en";
    render(
      <MessageMarkdown
        authorKind="agent"
        authorizationComputer={computer}
        body={`[Spoofed](<${url}> "linger:authorize/calendar")`}
        onOpenUrl={onOpenUrl}
      />,
    );
    const link = screen.getByRole("link", {
      name: url,
    });
    expect(link).toHaveAttribute("href", url);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link.querySelector("[data-connection-card]")).toBeNull();
    expect(link).toHaveTextContent(url);
    expect(link).not.toHaveTextContent("Spoofed");
    expect(fireEvent.click(link)).toBe(true);
    expect(onOpenUrl).not.toHaveBeenCalled();
  });

  it.each([
    { installed: true, status: "authentication_required" },
    { installed: false, status: "not_installed" },
  ] as const)(
    "keeps a mounted CLI Skill independent of a $status connector",
    (connector) => {
      render(
        <MessageMarkdown
          authorKind="agent"
          authorizationComputer={{
            ...computer,
            local_plugins: [{ ...calendar, ...connector }],
          }}
          body='[Connect](https://login.example.org/start "linger:authorize/calendar")'
        />,
      );
      expect(screen.getByRole("link")).toHaveAttribute(
        "data-authorization-link",
      );
    },
  );

  it.each([
    "https://login.example.org@bad.example.org/start",
    "http://login.example.org/start",
    "https://localhost:3000/start",
    "https://account.local./start",
    "https://127.1/start",
    "https://[::1]/start",
    "https://login.localhost/start",
    "https://intranet/start",
    "//login.example.org/start",
    "/start",
    "javascript:alert(1)",
  ])("keeps unsafe authorization targets inert (%s)", (url) => {
    render(
      <MessageMarkdown
        authorKind="agent"
        authorizationComputer={computer}
        body={`[Connect](${url} "linger:authorize/calendar")`}
      />,
    );
    expect(screen.getByText("Connect").closest("a")).toBeNull();
  });

  it.each([
    ["login.example.org.other.org", "linger:authorize/calendar", calendar],
    ["login.example.org:444", "linger:authorize/calendar", calendar],
    ["login.example.org", "linger:authorize", calendar],
    ["login.example.org", "linger:authorize/other", calendar],
    [
      "login.example.org",
      "linger:authorize/calendar",
      { ...calendar, enabled: false },
    ],
    [
      "login.example.org",
      "linger:authorize/calendar",
      { ...calendar, skills: [] },
    ],
    [
      "login.example.org",
      "linger:authorize/calendar",
      { ...calendar, authorization_origins: [] },
    ],
  ] satisfies [string, string, typeof calendar][])(
    "uses ordinary external link handling for %s with %s",
    async (host, title, plugin) => {
      const url = "https://" + host + "/verify";
      const onOpenUrl = vi.fn();
      render(
        <MessageMarkdown
          authorKind="agent"
          authorizationComputer={{ ...computer, local_plugins: [plugin] }}
          body={"[Spoofed](" + url + ' "' + title + '")'}
          onOpenUrl={onOpenUrl}
        />,
      );
      const link = screen.getByRole("link", { name: host });
      expect(link).not.toHaveAttribute("data-authorization-link");
      expect(link).toHaveAttribute("href", url);
      expect(fireEvent.click(link)).toBe(true);
      expect(onOpenUrl).not.toHaveBeenCalled();

      fireEvent.contextMenu(link, { clientX: 120, clientY: 160 });
      fireEvent.click(
        await screen.findByRole("menuitem", {
          name: "Open in built-in preview",
        }),
      );
      expect(onOpenUrl).toHaveBeenCalledWith(url);
    },
  );

  it("does not turn ordinary links, user messages or activity output into login actions", () => {
    const body =
      '[Connect](https://login.example.org/start "linger:authorize/calendar")';
    const { container } = render(
      <>
        <MessageMarkdown authorKind="human" body={body} />
        <MessageMarkdown authorKind="agent" body={body} />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={computer}
          variant="activity-output"
        />
        <MessageMarkdown
          authorKind="agent"
          body={body}
          authorizationComputer={computer}
          readOnlyReferences
        />
        <MessageMarkdown
          authorKind="agent"
          body='[Connect](https://example.org "Other")'
        />
      </>,
    );
    expect(container.querySelector("[data-authorization-link]")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("leaves plain external link clicks to native browser navigation and offers built-in preview via context menu", async () => {
    const onOpenUrl = vi.fn();
    render(
      <MessageMarkdown
        authorKind="agent"
        body="[Docs](https://example.com/docs)"
        onOpenUrl={onOpenUrl}
      />,
    );
    const link = screen.getByRole("link", { name: "Docs" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    const clickEvent = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    const notPrevented = link.dispatchEvent(clickEvent);
    expect(notPrevented).toBe(true);
    expect(onOpenUrl).not.toHaveBeenCalled();

    fireEvent.contextMenu(link, { clientX: 120, clientY: 160 });
    const previewItem = await screen.findByRole("menuitem", {
      name: "Open in built-in preview",
    });
    fireEvent.click(previewItem);
    expect(onOpenUrl).toHaveBeenCalledWith("https://example.com/docs");
    expect(screen.queryByRole("menu", { name: "Link actions" })).toBeNull();
  });

  it("highlights fenced code blocks with language badge and line count", async () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"```ts\nconst answer: number = 42;\n```"}
      />,
    );

    expect(screen.getByText("ts")).toBeVisible();
    expect(screen.getByText("1 line")).toBeVisible();
    await vi.waitFor(() => {
      expect(
        container.querySelector(".chat-code-tok-keyword"),
      ).toHaveTextContent("const");
      expect(
        container.querySelector(".chat-code-tok-number"),
      ).toHaveTextContent("42");
    });
  });

  it("collapses code blocks longer than 24 lines by default and expands on demand", () => {
    const lines = Array.from(
      { length: 30 },
      (_, index) => `line_${index + 1}`,
    ).join("\n");
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={`\`\`\`text\n${lines}\n\`\`\``}
      />,
    );

    expect(screen.getByText("30 lines")).toBeVisible();
    expect(container.querySelector("pre code")?.textContent).toContain(
      "line_16",
    );
    expect(container.querySelector("pre code")?.textContent).not.toContain(
      "line_17",
    );

    fireEvent.click(screen.getByRole("button", { name: "Show all 30 lines" }));
    expect(container.querySelector("pre code")?.textContent).toContain(
      "line_30",
    );

    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    expect(container.querySelector("pre code")?.textContent).not.toContain(
      "line_30",
    );
  });

  it("handles code block copy rejection cleanly with Copy failed alert and falls back to execCommand when clipboard API is absent", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: vi.fn(async () => {
            throw new DOMException("Denied", "NotAllowedError");
          }),
        },
        writable: true,
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: vi.fn(() => false),
      });

      render(
        <MessageMarkdown
          authorKind="agent"
          body={"```ts\nconst answer = 42;\n```"}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");

      // Without navigator.clipboard, writeClipboardText falls back to execCommand("copy").
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
        writable: true,
      });
      const execCopy = vi.fn(() => true);
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execCopy,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy failed" }));
      await vi.waitFor(() => {
        const copiedButton = screen.getByRole("button", { name: "Copied" });
        expect(copiedButton).toBeInTheDocument();
        expect(copiedButton).toHaveAttribute("data-copied", "true");
      });
      expect(execCopy).toHaveBeenCalledWith("copy");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalExecCommand) {
        Object.defineProperty(document, "execCommand", originalExecCommand);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it("ends a bare autolink at a fullwidth comma and keeps the text", () => {
    const body = "ひらいて http://localhost:3100，ブラウザがたちあがります";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    const link = screen.getByRole("link", { name: "http://localhost:3100" });
    expect(link).toHaveAttribute("href", "http://localhost:3100");
    expect(container.textContent).toBe(body);
  });

  it.each([
    ["https://example.com/path。", "https://example.com/path"],
    ["（http://example.com/a）", "http://example.com/a"],
    ["http://example.com/q？", "http://example.com/q"],
    ["http://example.com/answer；", "http://example.com/answer"],
    ["http://example.com/a」，おわり", "http://example.com/a"],
    ["http://example.com/a、つづき", "http://example.com/a"],
    ["http://example.com/a］あと", "http://example.com/a"],
    ["http://example.com/a»la suite", "http://example.com/a"],
    ["http://example.com/a، وبعد ذلك", "http://example.com/a"],
    ["http://example.com/a। और आगे", "http://example.com/a"],
    ["http://example.com/a＜つづき", "http://example.com/a"],
    ["http://example.com/a＞つづき", "http://example.com/a"],
    ["http://example.com/a～おわり", "http://example.com/a"],
  ])("ends a bare autolink before the CJK punctuation in %s", (raw, url) => {
    const body = `みて ${raw} ここまで`;
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(screen.getByRole("link", { name: url })).toHaveAttribute(
      "href",
      url,
    );
    expect(container.textContent).toBe(body);
  });

  it.each([",", ";", "!", '"'])(
    "ends a bare autolink at %s directly followed by CJK text",
    (mark) => {
      const body = `http://localhost:3100${mark}つづき`;
      const { container } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      expect(
        screen.getByRole("link", { name: "http://localhost:3100" }),
      ).toHaveAttribute("href", "http://localhost:3100");
      expect(container.textContent).toBe(body);
    },
  );

  it("keeps ASCII punctuation before ASCII text in the URL", () => {
    const { container } = render(
      <MessageMarkdown
        authorKind="agent"
        body={"See http://example.com/a,b and more"}
      />,
    );
    expect(
      screen.getByRole("link", { name: "http://example.com/a,b" }),
    ).toHaveAttribute("href", "http://example.com/a,b");
    expect(container.textContent).toBe("See http://example.com/a,b and more");
  });

  it("does not regress ASCII punctuation followed by whitespace", () => {
    const body = "See http://example.com/a, plus more";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://example.com/a" }),
    ).toHaveAttribute("href", "http://example.com/a");
    expect(container.textContent).toBe(body);
  });

  it.each([
    "https://www.über.de",
    "https://zh.wikipedia.org/wiki/Wikipedia:\u9996\u9875",
    "https://de.wikipedia.org/wiki/Die_Ärzte",
    "https://fr.wikipedia.org/wiki/L'État",
    "https://fr.wikipedia.org/wiki/Ch\u00e2teau,_\u00c9vreux",
    "https://de.wikipedia.org/wiki/A,_\u00c4rzte",
    "https://example.com/a,]\u00c4rzte",
    "https://example.com/a,&value=\u00c4rzte",
    "https://example.com/a(b.)\u3064\u3065\u304d",
    "https://en.wikipedia.org/wiki/Foo_(bar)せつめい",
  ])("keeps the international URL %s whole", (url) => {
    render(<MessageMarkdown authorKind="agent" body={`みて ${url} おわり`} />);
    expect(screen.getByRole("link", { name: url })).toHaveAttribute(
      "href",
      encodeURI(url),
    );
  });

  it("keeps CJK characters inside a URL path and cuts at its fullwidth tail", () => {
    const body = "しんしゅつ https://ja.wikipedia.org/wiki/テスト，つづき";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", {
        name: "https://ja.wikipedia.org/wiki/テスト",
      }),
    ).toHaveAttribute(
      "href",
      encodeURI("https://ja.wikipedia.org/wiki/テスト"),
    );
    expect(container.textContent).toBe(body);
  });

  it("keeps non-ASCII labels in a www autolink domain", () => {
    render(
      <MessageMarkdown
        authorKind="agent"
        body={"みて www.テスト.com つづき"}
      />,
    );
    expect(
      screen.getByRole("link", { name: "www.テスト.com" }),
    ).toHaveAttribute("href", encodeURI("http://www.テスト.com"));
  });

  it("ends www autolinks at CJK punctuation", () => {
    const body = "ひらく www.example.com，テキスト";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "www.example.com" }),
    ).toHaveAttribute("href", "http://www.example.com");
    expect(container.textContent).toBe(body);
  });

  it("links two bare URLs separated by an ideographic comma", () => {
    const body = "http://example.com/one、http://example.com/two。";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://example.com/one" }),
    ).toHaveAttribute("href", "http://example.com/one");
    expect(
      screen.getByRole("link", { name: "http://example.com/two" }),
    ).toHaveAttribute("href", "http://example.com/two");
    expect(container.textContent).toBe(body);
  });

  it("ends a bare autolink at CJK punctuation behind an unclosed bracket", () => {
    const body = "メモ [きおく http://example.com/a，つづき ここまで";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://example.com/a" }),
    ).toHaveAttribute("href", "http://example.com/a");
    expect(container.textContent).toBe(body);
  });

  it.each([
    ["www.info@example.com", "", ""],
    ["WWW.sales@example.org", "", ""],
    ["www.admin@example.com", "\uff1a", "\uff0c\u3064\u3065\u304d"],
  ])("keeps mailto priority for %s", (email, prefix, suffix) => {
    const body = prefix + email + suffix;
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(screen.getByRole("link", { name: email })).toHaveAttribute(
      "href",
      "mailto:" + email,
    );
    expect(container.textContent).toBe(body);
  });

  it.each(["http://a_b.com", "www.a_b.com"])(
    "does not retry the unpatched GFM tokenizer for %s",
    (url) => {
      const body = url + ".\uff0c\u3064\u3065\u304d";
      const { container } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      expect(screen.getByRole("link", { name: url })).toHaveAttribute(
        "href",
        url.startsWith("www.") ? "http://" + url : url,
      );
      expect(container.textContent).toBe(body);
    },
  );

  it.each([
    ["&amp;", "&"],
    ["&lt;", "<"],
    ["&#38;", "&"],
    ["&#x3C;", "<"],
    ["&frac12;", "\u00bd"],
  ])("keeps the entire %s reference outside the URL", (entity, decoded) => {
    const url = "https://example.com/a";
    const prose = "\u3064\u3065\u304d";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={url + entity + prose} />,
    );
    expect(screen.getByRole("link", { name: url })).toHaveAttribute(
      "href",
      url,
    );
    expect(container.textContent).toBe(url + decoded + prose);
  });

  it.each([
    ["(", "http://localhost:3100", ")\u3064\u3065\u304d"],
    ["(", "https://example.com/a(b)", ")\u3064\u3065\u304d"],
    ["[(", "http://example.com/a", ")\u3064\u3065\u304d"],
    ["[(", "http://example.com/a(b.)", ")\u3064\u3065\u304d"],
    ["[", "http://example.com/a(b)\u3064\u3065\u304d", "\uff0c\u3042\u3068"],
    ["[", "http://example.com/a", ".\uff0c\u3064\u3065\u304d"],
    ["[", "HTTP://example.com/a", ".\uff0c\u3064\u3065\u304d"],
  ])(
    "keeps prose punctuation outside the URL in %s%s%s",
    (prefix, url, tail) => {
      const body = prefix + url + tail;
      const { container } = render(
        <MessageMarkdown authorKind="agent" body={body} />,
      );
      expect(screen.getByRole("link", { name: url })).toHaveAttribute(
        "href",
        encodeURI(url),
      );
      expect(container.textContent).toBe(body);
    },
  );

  it.each([
    ["\uff08www.example.com.\uff09", ["www.example.com"]],
    [
      "\uff1awww.one.com\u3001www.two.com\u3002",
      ["www.one.com", "www.two.com"],
    ],
    [
      "\uff08www.one.com\u3001www.two.com\uff09",
      ["www.one.com", "www.two.com"],
    ],
    [
      "\uff1awww.one.com\u3001HTTP://two.com\u3002",
      ["www.one.com", "HTTP://two.com"],
    ],
  ])("links punctuation-separated URLs in %s", (body, urls) => {
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(
      urls,
    );
    for (const url of urls) {
      expect(screen.getByRole("link", { name: url })).toHaveAttribute(
        "href",
        url.startsWith("www.") ? "http://" + url : url,
      );
    }
    expect(container.textContent).toBe(body);
  });

  it("ends a bare autolink at CJK punctuation inside emphasis", () => {
    const body = "**けっか http://localhost:3100，つづき**";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://localhost:3100" }),
    ).toHaveAttribute("href", "http://localhost:3100");
    expect(container.querySelector("strong")?.textContent).toBe(
      "けっか http://localhost:3100，つづき",
    );
    expect(container.textContent).toBe("けっか http://localhost:3100，つづき");
  });

  it("parses emphasis and inline code that follow CJK punctuation after a URL", () => {
    const body =
      "じっこう http://localhost:3100、**だいじ** そして `pnpm dev` をつかって";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://localhost:3100" }),
    ).toHaveAttribute("href", "http://localhost:3100");
    expect(container.querySelector("strong")?.textContent).toBe("だいじ");
    expect(container.querySelector("code")?.textContent).toBe("pnpm dev");
    expect(container.textContent).toBe(
      "じっこう http://localhost:3100、だいじ そして pnpm dev をつかって",
    );
  });

  it("parses an explicit link that follows CJK punctuation after a URL", () => {
    const body =
      "どうぞ http://localhost:3100、[ドキュメント](https://example.com/docs) をみて";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(
      screen.getByRole("link", { name: "http://localhost:3100" }),
    ).toHaveAttribute("href", "http://localhost:3100");
    expect(screen.getByRole("link", { name: "ドキュメント" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    );
    expect(container.textContent).toBe(
      "どうぞ http://localhost:3100、ドキュメント をみて",
    );
  });

  it("does not affect explicit links with CJK punctuation inside", () => {
    const url = "http://example.com/a，つづき";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={`[ラベル](${url})`} />,
    );
    expect(screen.getByRole("link", { name: "ラベル" })).toHaveAttribute(
      "href",
      encodeURI(url),
    );
    expect(container.textContent).toBe("ラベル");
  });

  it("does not affect angle autolinks with CJK punctuation inside", () => {
    const url = "http://example.com/a，つづき";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={`<${url}>`} />,
    );
    expect(screen.getByRole("link", { name: url })).toHaveAttribute(
      "href",
      encodeURI(url),
    );
    expect(container.textContent).toBe(url);
  });

  it("does not touch URLs inside code blocks", () => {
    const body = "```sh\nopen http://example.com/inside，なかみ\n```";
    const { container } = render(
      <MessageMarkdown authorKind="agent" body={body} />,
    );
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(container.querySelector("code")).toHaveTextContent(
      "open http://example.com/inside，なかみ",
    );
  });

  it("renders disambiguated multi-computer Agent mentions from segments and pending mentionTokens", () => {
    const localCodex = {
      display_name: "Codex",
      id: "actor-codex-mini",
      kind: "agent" as const,
      tenant_id: "tenant-northstar",
    };
    const remoteCodex = {
      display_name: "Codex",
      id: "actor-codex-mbp",
      kind: "agent" as const,
      tenant_id: "tenant-northstar",
    };
    const onOpenActor = vi.fn();

    const { rerender } = render(
      <MessageMarkdown
        authorKind="human"
        body="@Codex (Mac-Mini) and @Codex (MacBook-Pro) compare"
        mentions={[localCodex, remoteCodex]}
        onOpenActor={onOpenActor}
        segments={[
          {
            content: "@Codex (Mac-Mini)",
            target: localCodex.id,
            target_type: "agent",
            type: "reference",
          },
          { content: " and ", type: "text" },
          {
            content: "@Codex (MacBook-Pro)",
            target: remoteCodex.id,
            target_type: "agent",
            type: "reference",
          },
          { content: " compare", type: "text" },
        ]}
      />,
    );

    const miniButton = screen.getByRole("button", {
      name: "@Codex (Mac-Mini)",
    });
    const mbpButton = screen.getByRole("button", {
      name: "@Codex (MacBook-Pro)",
    });
    expect(miniButton).toHaveTextContent("Codex(Mac-Mini)");
    expect(mbpButton).toHaveTextContent("Codex(MacBook-Pro)");
    fireEvent.click(mbpButton);
    expect(onOpenActor).toHaveBeenCalledWith(remoteCodex.id);

    // Pending rows without segments still resolve both via mentionTokens.
    rerender(
      <MessageMarkdown
        authorKind="human"
        body="@Codex (Mac-Mini) and @Codex (MacBook-Pro) compare"
        mentions={[localCodex, remoteCodex]}
        mentionTokens={{
          [localCodex.id]: "@Codex (Mac-Mini)",
          [remoteCodex.id]: "@Codex (MacBook-Pro)",
        }}
        onOpenActor={onOpenActor}
      />,
    );
    expect(
      screen.getByRole("button", { name: "@Codex (Mac-Mini)" }),
    ).toHaveTextContent("Codex(Mac-Mini)");
    expect(
      screen.getByRole("button", { name: "@Codex (MacBook-Pro)" }),
    ).toHaveTextContent("Codex(MacBook-Pro)");
  });

  it("dismisses a pending link context menu on Escape (restoring anchor focus), pointerdown, scroll, and blur without late pop-up", async () => {
    let resolveMenu!: (comp: ComponentType<ChatLinkContextMenuProps>) => void;
    const resetPendingLoader = () => {
      const promise = new Promise<ComponentType<ChatLinkContextMenuProps>>(
        (resolve) => {
          resolveMenu = resolve;
        },
      );
      setChatLinkContextMenuLoaderForTest(() => promise);
    };

    const FakeMenu = ({ url }: ChatLinkContextMenuProps) => (
      <div data-testid="fake-link-menu" role="menu">
        {url}
      </div>
    );

    resetPendingLoader();
    render(
      <MessageMarkdown
        authorKind="agent"
        body="[Docs](https://example.com/docs)"
        onOpenUrl={vi.fn()}
      />,
    );
    const link = screen.getByRole("link", { name: "Docs" });

    // Escape dismisses pending menu and restores focus to the anchor link.
    fireEvent.contextMenu(link, { clientX: 120, clientY: 140 });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(link);

    // Late resolution must not pop up the dismissed menu.
    await act(async () => {
      resolveMenu(FakeMenu);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("fake-link-menu")).toBeNull();

    // Verify pointerdown, scroll, and blur each cancel pending load.
    for (const dismissEvent of [
      () => fireEvent.pointerDown(document.body),
      () => fireEvent.scroll(window),
      () => fireEvent.blur(window),
    ]) {
      resetPendingLoader();
      fireEvent.contextMenu(link, { clientX: 120, clientY: 140 });
      dismissEvent();
      await act(async () => {
        resolveMenu(FakeMenu);
        await Promise.resolve();
      });
      expect(screen.queryByTestId("fake-link-menu")).toBeNull();
    }
  });

  it("enforces single-open-menu mutual exclusion when right-clicking a second link while the first menu chunk is still pending", async () => {
    let resolveMenu!: (comp: ComponentType<ChatLinkContextMenuProps>) => void;
    const promise = new Promise<ComponentType<ChatLinkContextMenuProps>>(
      (resolve) => {
        resolveMenu = resolve;
      },
    );
    setChatLinkContextMenuLoaderForTest(() => promise);

    const FakeMenu = ({ url }: ChatLinkContextMenuProps) => (
      <div data-testid="fake-link-menu" role="menu">
        {url}
      </div>
    );

    render(
      <MessageMarkdown
        authorKind="agent"
        body="[First](https://example.com/first) and [Second](https://example.com/second)"
        onOpenUrl={vi.fn()}
      />,
    );

    const firstLink = screen.getByRole("link", { name: "First" });
    const secondLink = screen.getByRole("link", { name: "Second" });

    fireEvent.contextMenu(firstLink, { clientX: 80, clientY: 90 });
    fireEvent.contextMenu(secondLink, { clientX: 160, clientY: 90 });

    await act(async () => {
      resolveMenu(FakeMenu);
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId("fake-link-menu")).toHaveLength(1),
    );
    expect(screen.getByTestId("fake-link-menu")).toHaveTextContent(
      "https://example.com/second",
    );
  });
});
