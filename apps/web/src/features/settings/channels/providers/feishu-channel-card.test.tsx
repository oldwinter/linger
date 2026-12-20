import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import {
  feishuPortalForRegion,
  feishuRegionFromBinding,
  FeishuChannelCard,
} from "./feishu-channel-card";

function renderFeishuCard(
  binding: Parameters<typeof FeishuChannelCard>[0]["binding"],
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = {
    client: { api: {} },
  } as unknown as TeamHubRuntime;
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <FeishuChannelCard
            available
            binding={binding}
            defaultOpen
            loading={false}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("Feishu region editing", () => {
  it("preserves an existing Lark binding and defaults new bindings to Feishu", () => {
    expect(
      feishuRegionFromBinding({
        id: "imc_mock",
        provider: "feishu",
        enabled: true,
        region: "lark",
        runtime_status: "connected",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
      }),
    ).toBe("lark");
    expect(feishuRegionFromBinding(undefined)).toBe("feishu");
  });

  it("maps the selected region to the matching setup portal", () => {
    expect(feishuPortalForRegion("feishu")).toBe("https://open.feishu.cn");
    expect(feishuPortalForRegion("lark")).toBe("https://open.larksuite.com");
  });

  it("renders an existing Lark binding with the Lark portal and masked secret field", async () => {
    renderFeishuCard({
      id: "imc_lark",
      provider: "feishu",
      enabled: true,
      region: "lark",
      bot_username: "mock_lark_bot",
      runtime_status: "connected",
      remote_user_id: "ou_mock",
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-20T00:00:00Z",
    });
    expect(screen.getByRole("link", { name: /open.*lark/i })).toHaveAttribute(
      "href",
      "https://open.larksuite.com",
    );
    fireEvent.click(
      screen.getByRole("button", { name: /change credentials/i }),
    );
    expect(await screen.findByLabelText(/Region/i)).toHaveValue("lark");
    expect(screen.getByLabelText("App Secret")).toHaveAttribute(
      "type",
      "password",
    );
    expect(screen.getByText("30-second setup guide")).toBeVisible();
  });
});
