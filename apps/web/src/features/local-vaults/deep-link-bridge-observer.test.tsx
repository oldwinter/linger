import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { DeepLinkShellBridge } from "./deep-link-bridge";

vi.mock("./local-vault-citations-card", () => ({
  default: ({ markdown }: { markdown: string }) => (
    <div data-testid="mock-lv-citations-card">{markdown}</div>
  ),
}));

describe("Wave 1D C-07 declarative local vault citations without body MutationObserver", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not scan document.body for [data-lv-cites] on unrelated DOM mutations", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const querySpy = vi.spyOn(document, "querySelectorAll");

    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <DeepLinkShellBridge tenantId={runtime.seed.tenant.id} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const scratch = document.createElement("div");
    document.body.appendChild(scratch);
    try {
      querySpy.mockClear();
      await act(async () => {
        for (let index = 0; index < 100; index += 1) {
          const child = document.createElement("span");
          child.textContent = `mutation-${index}`;
          scratch.appendChild(child);
        }
        await Promise.resolve();
      });

      const vaultScanCalls = querySpy.mock.calls.filter(
        ([selector]) =>
          typeof selector === "string" && selector.includes("data-lv-cites"),
      );
      expect(vaultScanCalls).toHaveLength(0);
    } finally {
      scratch.remove();
      view.unmount();
    }
  });

  it("mounts LocalVaultCitationsCard declaratively inside MessageMarkdown data-lv-cites container", async () => {
    const queryClient = new QueryClient();
    const { container } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageMarkdown
            authorKind="agent"
            body="Summary note [vault:lvlt_1|notes/roadmap.md|L10]"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const card = await screen.findByTestId("mock-lv-citations-card");
    expect(card).toHaveTextContent("[vault:lvlt_1|notes/roadmap.md|L10]");
    const host = container.querySelector("[data-lv-cites]");
    expect(host).not.toBeNull();
    expect(host?.contains(card)).toBe(true);
  });
});
