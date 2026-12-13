import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthShell } from "@/features/auth/auth-shell";
import { TeamHubLoginPage } from "@/features/auth/teamhub-login-page";
import { AboutSettingsPage } from "@/features/settings/about-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  UPSTREAM_LINGER_COPYRIGHT,
  UPSTREAM_LINGER_COPYRIGHT_HOLDER,
  UPSTREAM_LINGER_LICENSE_URL,
  UPSTREAM_LINGER_LOGO_SRC,
  UPSTREAM_LINGER_NOTICE_URL,
  UPSTREAM_LINGER_REPO_URL,
} from "./upstream-attribution.constants";
import { UpstreamAttributionRailItem } from "./upstream-linger-mark";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

// Exact SHA-256 digests of the unmodified upstream Linger SVG logo assets
// (dark charcoal #141414 + warm amber #FDA946 dot, never recolored).
const EXPECTED_UPSTREAM_SVG_SHA256: Record<string, string> = {
  "apps/web/public/upstream-linger-logo.svg":
    "91042f408465f3e93b6f6e79833e80246fa55f690afdd1b18754345455c43ec0",
  "apps/web/public/linger-wordmark.svg":
    "378c2e85df3fae32a0761e2f701ea9c0ce0ff32274be3b5be235b6d4ecf17891",
  "assets/logo-horizontal.svg":
    "a0aa9e9fc9f9ba51456486bdacbca16f24234b922a23fe9bedf5ec45dceaf86b",
};

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function sha256File(relativePath: string): string {
  return createHash("sha256")
    .update(readFileSync(path.join(REPO_ROOT, relativePath)))
    .digest("hex");
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Modified Apache 2.0 Section 1(b) license & logo attribution guard", () => {
  it("preserves LICENSE, NOTICE, README, Dockerfile, and index.html copyright & clause 1(b) notices", () => {
    const license = readRepoFile("LICENSE");
    expect(license).toContain("LOGO and copyright information");
    expect(license).toContain("apps/web/");
    expect(license).toContain(UPSTREAM_LINGER_COPYRIGHT_HOLDER);
    expect(license).toContain(UPSTREAM_LINGER_COPYRIGHT);

    const notice = readRepoFile("NOTICE");
    expect(notice).toContain("simplexai-labs/linger");
    expect(notice).toContain(UPSTREAM_LINGER_COPYRIGHT_HOLDER);
    expect(notice).toContain("Modified Apache License 2.0");
    expect(notice).toContain("Section 1(b)");

    const readme = readRepoFile("README.md");
    expect(readme).toContain('src="assets/logo-horizontal.svg"');
    expect(readme).toContain("[Linger Open Source License](LICENSE)");
    expect(readme).toContain("[NOTICE](NOTICE)");
    expect(readme).toContain(UPSTREAM_LINGER_COPYRIGHT_HOLDER);

    const webIndex = readRepoFile("apps/web/index.html");
    expect(webIndex).toContain(UPSTREAM_LINGER_COPYRIGHT);

    const dockerignore = readRepoFile(".dockerignore");
    expect(dockerignore).toMatch(/^!LICENSE$/m);
    expect(dockerignore).toMatch(/^!NOTICE$/m);

    const webDockerfile = readRepoFile("apps/web/Dockerfile");
    expect(webDockerfile).toContain("COPY LICENSE NOTICE ./");
  });

  it("keeps original upstream Linger SVG logo assets unmodified and free of fork recoloring", () => {
    for (const [relativePath, expectedHash] of Object.entries(
      EXPECTED_UPSTREAM_SVG_SHA256,
    )) {
      expect(sha256File(relativePath), relativePath).toBe(expectedHash);
      const svg = readRepoFile(relativePath);
      expect(svg, `${relativePath} must retain upstream amber dot`).toContain(
        "#FDA946",
      );
      expect(
        svg,
        `${relativePath} must not recolor the upstream Linger mark to fork cyan`,
      ).not.toMatch(/#38BDF8/iu);
    }
  });

  it("mounts upstream attribution in room navigation and full-page route error shells", () => {
    const roomNavigation = readRepoFile(
      "apps/web/src/features/rooms/room-navigation.tsx",
    );
    expect(roomNavigation).toContain("UpstreamAttributionRailItem");
    expect(roomNavigation).toContain("${tenantPrefix}/settings/about");

    const errorView = readRepoFile(
      "apps/web/src/app/full-page-route-error-view.tsx",
    );
    expect(errorView).toContain("UpstreamAttributionFooter");
  });

  it("renders the unmodified upstream Linger logo and copyright footer inside AuthShell", () => {
    const { container } = render(
      <AuthShell subtitle="Welcome back to LingerX." title="Log in">
        <div>Form</div>
      </AuthShell>,
    );

    const footer = container.querySelector("footer.auth-footer");
    expect(footer).not.toBeNull();
    const logo = footer?.querySelector('img[data-upstream-linger-logo="true"]');
    expect(logo).not.toBeNull();
    expect(logo).toHaveAttribute("src", UPSTREAM_LINGER_LOGO_SRC);
    expect(footer).toHaveTextContent("Powered by Linger");
    expect(footer).toHaveTextContent(UPSTREAM_LINGER_COPYRIGHT);

    const licenseLink = screen.getByRole("link", { name: "License" });
    expect(licenseLink).toHaveAttribute("href", UPSTREAM_LINGER_LICENSE_URL);
  });

  it("renders upstream attribution on the Desktop local workspace launch surface", () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.16.20",
      platform: "darwin",
      localWorkspace: {
        isLocal: vi.fn().mockResolvedValue(true),
      },
      localAccount: {
        available: vi.fn().mockResolvedValue(false),
        signIn: vi.fn().mockResolvedValue({ ok: false }),
      },
    };
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/login"]}>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const footer = container.querySelector(
      '[data-upstream-attribution="footer"]',
    );
    expect(footer).not.toBeNull();
    const logo = footer?.querySelector('img[data-upstream-linger-logo="true"]');
    expect(logo).toHaveAttribute("src", UPSTREAM_LINGER_LOGO_SRC);
    expect(footer).toHaveTextContent("Powered by Linger");
    expect(footer).toHaveTextContent(UPSTREAM_LINGER_COPYRIGHT);
  });

  it("renders upstream logo, copyright, Section 1(b) notice, and links in Settings > About (en and zh-CN)", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AboutSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      container.querySelector('[data-upstream-attribution="inline"]'),
    ).toHaveTextContent(UPSTREAM_LINGER_COPYRIGHT);

    const card = container.querySelector(
      '[data-upstream-attribution="about-card"]',
    );
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent("Open Source & Attribution");
    expect(card).toHaveTextContent("Modified Apache 2.0");
    expect(card).toHaveTextContent(UPSTREAM_LINGER_COPYRIGHT);
    expect(card).toHaveTextContent("Section 1(b)");

    const upstreamLogo = screen.getByRole("img", { name: "Linger" });
    expect(upstreamLogo).toHaveAttribute("src", UPSTREAM_LINGER_LOGO_SRC);
    expect(upstreamLogo).toHaveAttribute("data-upstream-linger-logo", "true");

    const openButtons = card!.querySelectorAll("button");
    expect(openButtons).toHaveLength(3);
    fireEvent.click(openButtons[0]!);
    fireEvent.click(openButtons[1]!);
    fireEvent.click(openButtons[2]!);
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(3));
    expect(openSpy).toHaveBeenNthCalledWith(
      1,
      UPSTREAM_LINGER_REPO_URL,
      "_blank",
      "noopener,noreferrer",
    );
    expect(openSpy).toHaveBeenNthCalledWith(
      2,
      UPSTREAM_LINGER_LICENSE_URL,
      "_blank",
      "noopener,noreferrer",
    );
    expect(openSpy).toHaveBeenNthCalledWith(
      3,
      UPSTREAM_LINGER_NOTICE_URL,
      "_blank",
      "noopener,noreferrer",
    );

    await setLanguage("zh-CN");
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <AboutSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(card).toHaveTextContent(
      zhCN.upstreamAttribution.aboutSectionHeading,
    );
    expect(card).toHaveTextContent(zhCN.upstreamAttribution.poweredByLinger);
    expect(card).toHaveTextContent(UPSTREAM_LINGER_COPYRIGHT);
  });

  it("renders the sidebar attribution rail button in both collapsed and expanded states and navigates to About", () => {
    function LocationProbe() {
      const location = useLocation();
      return <output data-testid="rail-location">{location.pathname}</output>;
    }

    const { container, rerender } = render(
      <MemoryRouter initialEntries={["/t/ten_1/rooms/r1/chat"]}>
        <UpstreamAttributionRailItem
          expanded={false}
          to="/t/ten_1/settings/about"
        />
        <LocationProbe />
      </MemoryRouter>,
    );

    const collapsedBtn = screen.getByRole("button", {
      name: /Powered by Linger.*SIMPLEX AI TECHNOLOGIES PTE\. LTD\./u,
    });
    expect(
      container.querySelector('img[data-upstream-linger-logo="true"]'),
    ).toHaveAttribute("src", UPSTREAM_LINGER_LOGO_SRC);
    expect(collapsedBtn).not.toHaveTextContent("Powered by Linger");

    rerender(
      <MemoryRouter initialEntries={["/t/ten_1/rooms/r1/chat"]}>
        <UpstreamAttributionRailItem expanded to="/t/ten_1/settings/about" />
        <LocationProbe />
      </MemoryRouter>,
    );
    const expandedBtn = screen.getByRole("button", {
      name: /Powered by Linger.*SIMPLEX AI TECHNOLOGIES PTE\. LTD\./u,
    });
    expect(expandedBtn).toHaveTextContent("Powered by Linger");
    expect(
      container.querySelector('img[data-upstream-linger-logo="true"]'),
    ).toHaveAttribute("src", UPSTREAM_LINGER_LOGO_SRC);

    fireEvent.click(expandedBtn);
    expect(screen.getByTestId("rail-location")).toHaveTextContent(
      "/t/ten_1/settings/about",
    );
  });
});
