import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { ExternalAccessRequestDecisionView } from "./external-access-request-view";

// Covers commit 4b9bda805 (web-external-access-request-safe-http-url).

type ExternalAccessRequestView =
  components["schemas"]["ExternalAccessRequestDecisionView"];

function isExpectedSafeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

describe("ExternalAccessRequestDecisionView safeHttpUrl validation [4b9bda805]", () => {
  afterEach(() => {
    cleanup();
  });

  const baseView: ExternalAccessRequestView = {
    agent_actor_id: "agent-1",
    agent_display_name: "Atlas",
    channel_id: "C123",
    external_display_name: "Alice",
    external_user_id: "U123",
    prompt: "Allow access to this channel?",
    provider: "slack",
    workspace_id: "W123",
    workspace_name: "Acme",
  };

  it("renders a noopener noreferrer external link iff external_url is a valid non-hostless HTTP(S) URL", () => {
    const urlCandidateArb = fc.oneof(
      fc.constant(undefined),
      fc.constantFrom(
        "",
        "   ",
        "https:///hostless",
        "http:///hostless/path",
        "https://",
        "http://",
        "https:// /space",
        "https://example.com/a b",
        "javascript:alert(1)",
        "JAVASCRIPT:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "ftp://files.example.com/doc",
        "mailto:alice@example.com",
        "//protocol-relative.example.com/path",
        "https://:8080/no-host",
        "https://[invalid-ipv6/path",
        "https://example.com",
        "  https://example.com/path?x=1#frag  ",
        "HTTP://sub.example.org:8443/a/b",
        "https://[::1]:3000/thread",
      ),
      fc.webUrl({ validSchemes: ["http", "https"] }),
      fc.webUrl({ validSchemes: ["http", "https"] }).map((url) => `  ${url}  `),
      fc
        .stringMatching(/^[a-z0-9./:@?#_-]{0,24}$/)
        .map((suffix) => `https:///${suffix}`),
      fc.string({ maxLength: 40 }),
    );

    fc.assert(
      fc.property(urlCandidateArb, (externalUrl) => {
        cleanup();
        const view: ExternalAccessRequestView = {
          ...baseView,
          external_url: externalUrl,
        };

        const { container } = render(
          <ExternalAccessRequestDecisionView view={view} />,
        );
        const link = container.querySelector<HTMLAnchorElement>("a");
        const expected = isExpectedSafeHttpUrl(externalUrl);

        if (expected) {
          expect(link).not.toBeNull();
          expect(link!.getAttribute("href")).toBe(expected);
          expect(link!.getAttribute("rel")).toBe("noopener noreferrer");
          expect(link!.getAttribute("target")).toBe("_blank");
          const parsed = new URL(link!.getAttribute("href")!);
          expect(["http:", "https:"]).toContain(parsed.protocol);
          expect(parsed.hostname.length).toBeGreaterThan(0);
        } else {
          expect(link).toBeNull();
        }
      }),
      { numRuns: 50 },
    );
  });
});
