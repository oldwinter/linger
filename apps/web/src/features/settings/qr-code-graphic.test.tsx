import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { PhonePairingDialog } from "./phone-pairing-dialog";
import { QrCodeGraphic } from "./qr-code-graphic";
import { SettingRow } from "./settings-ui";

describe("QrCodeGraphic", () => {
  it("renders short, UTF-8, and long (>271 byte) payloads with responsive theme-safe classes", () => {
    const longUrl = `https://weixin.qq.com/qr/test?payload=${"a".repeat(320)}&label=\u4f60\u597d`;
    render(<QrCodeGraphic label="WeChat QR" value={longUrl} />);

    const svg = screen.getByRole("img", { name: "WeChat QR" });
    expect(svg).toHaveClass("max-w-full", "h-auto");
    expect(svg.querySelector("rect")?.getAttribute("class")).toContain(
      "fill-white",
    );
    const path = svg.querySelector("path");
    expect(path?.getAttribute("class")).toContain("fill-black");
    expect(path?.getAttribute("d")?.length).toBeGreaterThan(100);
  });

  it("renders PhonePairingDialog QR responsively without fixed 320px overflow and wraps SettingRow text", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", "/v0/me/phone-pairings", () => ({
      code: "PAIR-390",
      computer_name: "Home Mac mini",
      expires_at: new Date(Date.now() + 120_000).toISOString(),
      lan_urls: ["http://192.168.1.50:8080"],
      pairing_uri: "lingerx://pair?code=PAIR-390&host=192.168.1.50",
      relay_url: "https://relay.example.invalid",
    }));
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      tailscale_addresses: [],
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <PhonePairingDialog
              knownPhoneIds={[]}
              onClose={vi.fn()}
              onPaired={vi.fn()}
            />
            <SettingRow
              description="super-long-unbreakable-address@subdomain.example-company.invalid"
              label="AccountIdentifierWithoutSpacesForNarrowCards"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const qr = await screen.findByRole("img", {
      name: "Pairing code",
    });
    expect(qr).toHaveClass("max-w-full", "h-auto", "size-full");
    expect(qr.parentElement).toHaveClass(
      "aspect-square",
      "w-full",
      "max-w-[260px]",
    );
    expect(qr).not.toHaveAttribute("width", "320");

    expect(
      screen.getByText("AccountIdentifierWithoutSpacesForNarrowCards"),
    ).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
    expect(
      screen.getByText(
        "super-long-unbreakable-address@subdomain.example-company.invalid",
      ),
    ).toHaveClass("min-w-0", "[overflow-wrap:anywhere]");
  });
});
