import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { WebSearchKeyForm } from "./web-search-key-form";

function renderForm(keyUrl: unknown, runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <WebSearchKeyForm
          backend={{
            id: "tavily",
            key_url: keyUrl as string | undefined,
            name: "Tavily",
          }}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, runtime };
}

describe("WebSearchKeyForm URL sanitization and crash resilience", () => {
  it.each([
    ["data URL", "data:text/html,<h1>Phishing</h1>"],
    ["file URL", "file:///etc/passwd"],
    ["credentialed URL", "https://user:pass@evil.example/api-keys"],
    ["javascript URL", "javascript:alert('XSS_POC')"],
    ["invalid URL", "not-a-valid-url"],
    ["WHATWG triple-slash @", "https:///@evil.example/keys"],
    ["WHATWG missing slashes", "https:evil.example/keys"],
    ["backslash confusion", "https://good.example\\@evil.example/keys"],
    ["newline control char", "https://tavily.com/keys\nInjected"],
    ["insecure http URL", "http://insecure.example/keys"],
    ["number", 123],
    ["null", null],
    ["object", {}],
  ] as const)(
    "blocks unsafe or invalid key_url (%s) without crashing or rendering a link",
    (_label, rawUrl) => {
      const { container } = renderForm(rawUrl);

      const input = screen.getByLabelText("Tavily API key");
      expect(input).toBeVisible();
      expect(input).not.toHaveAttribute("aria-describedby");
      expect(container.querySelectorAll("a[href]")).toHaveLength(0);
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByRole("button", { name: "Save key" })).toBeDisabled();
    },
  );

  it("falls back to generic keyRejected error without crashing when key_url is invalid or unsafe", async () => {
    for (const badUrl of [
      "not-a-valid-url",
      "data:text/html,<h1>Phishing</h1>",
    ]) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("PUT", "/v0/web-search/backends/{backend}/key", () =>
        teamHubErrorResponse(400, "WEB_SEARCH_KEY_REJECTED"),
      );
      const { unmount } = renderForm(badUrl, runtime);

      fireEvent.change(screen.getByLabelText("Tavily API key"), {
        target: { value: "tvly-bad-key" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save key" }));

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Tavily rejected this key. Check it and paste it again.",
      );
      unmount();
    }
  });

  it.each([
    ["https://app.tavily.com/home", "app.tavily.com/home"],
    ["https://www.brave.com/search/api/", "brave.com/search/api"],
  ] as const)(
    "renders a safe external link for benign https URL %s",
    (validUrl, expectedLabel) => {
      renderForm(validUrl);

      const link = screen.getByRole("link", { name: expectedLabel });
      expect(link).toHaveAttribute("href", validUrl);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    },
  );
});
