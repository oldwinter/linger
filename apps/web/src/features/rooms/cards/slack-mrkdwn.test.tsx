// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { SlackMrkdwn } from "./slack-mrkdwn";

afterEach(() => {
  cleanup();
});

const chaosVectors = [
  "<javascript:alert(1)|x>",
  "<data:text/html,owned|x>",
  "<file:///etc/passwd|x>",
  "<http://user:pass@evil.example/x|x>",
  "<https://user:pass@evil.example/x|x>",
  "<https://evil.example\\@good.example|x>",
  "<https:evil.example/x|x>",
  "<https:///evil.example/x|x>",
];

describe("SlackMrkdwn URL sanitization", () => {
  it.each(chaosVectors)(
    "renders the rejected URL as plain text: %s",
    (text) => {
      const { container } = render(<SlackMrkdwn text={text} />);

      expect(container.querySelectorAll("a")).toHaveLength(0);
      expect(container).toHaveTextContent(text);
    },
  );

  it.each([
    "<https://example.com/\u0000docs|x>",
    "<https://example.com/\rdocs|x>",
    "<https://example.com/\ndocs|x>",
    "<https://example.com/\u007fdocs|x>",
    "<https:///@evil.example|x>",
    "<mailto:team\u0000@example.com|x>",
    "<mailto:team\\@example.com|x>",
    "<mailto:@example.com|x>",
    "<//evil.example|x>",
  ])("rejects URL sanitizer bypasses: %s", (text) => {
    const { container } = render(<SlackMrkdwn text={text} />);

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("x");
  });

  it.each([
    [
      "<https://example.com/docs?a=1|Docs>",
      "Docs",
      "https://example.com/docs?a=1",
    ],
    [
      "<http://example.com/status|Status>",
      "Status",
      "http://example.com/status",
    ],
    ["<mailto:team@example.com|Email>", "Email", "mailto:team@example.com"],
  ])("renders a safe %s link", (text, label, href) => {
    const { container } = render(<SlackMrkdwn text={text} />);
    const link = container.querySelector("a");

    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(link).toHaveTextContent(label);
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it.each([
    "<https://example.com/docs\t|Docs>",
    "<https://example.com/docs |Docs>",
    "<https:// example.com/docs|Docs>",
    "< https://example.com/docs|Docs>",
  ])("degrades whitespace-containing URL to text: %s", (text) => {
    const { container } = render(<SlackMrkdwn text={text} />);

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("Docs");
  });
});
