import { describe, expect, it } from "vitest";

import {
  assertSafeSelfHostedUrl,
  assertSafeSelfHostedWsUrl,
} from "../src/channels/providers/selfhosted-url.js";
import {
  safeMatrixFormattedBody,
  splitMatrixMarkdown,
} from "../src/channels/providers/matrix/protocol.js";
import {
  extractMattermostPairingCode,
  splitMattermostMarkdown,
} from "../src/channels/providers/mattermost/protocol.js";

describe("Wave 2C self-hosted URL guard", () => {
  it("rejects metadata and credentials in URLs", () => {
    expect(() =>
      assertSafeSelfHostedUrl("http://169.254.169.254", true),
    ).toThrow();
    expect(() =>
      assertSafeSelfHostedUrl("https://user:pass@example.com"),
    ).toThrow();
    expect(() => assertSafeSelfHostedUrl("http://127.0.0.1")).toThrow();
    expect(assertSafeSelfHostedWsUrl("https://chat.example.com")).toBe(
      "wss://chat.example.com/",
    );
  });
  it("keeps fenced markdown balanced and escapes Matrix HTML", () => {
    const parts = splitMatrixMarkdown(
      "```\n<unsafe>\n```\n" + "x".repeat(100),
      40,
    );
    expect(
      parts.every((part) => (part.match(/```/gu)?.length ?? 0) % 2 === 0),
    ).toBe(true);
    expect(safeMatrixFormattedBody("<script>alert(1)</script>")).toContain(
      "&lt;script&gt;",
    );
  });
  it("recognizes Mattermost pairing codes", () => {
    expect(extractMattermostPairingCode("Please send ABC234")).toBe("ABC234");
    expect(
      splitMattermostMarkdown("a".repeat(40), 10).every(
        (part) => part.length <= 10,
      ),
    ).toBe(true);
  });
});
