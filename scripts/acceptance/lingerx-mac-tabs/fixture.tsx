import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { desktopPlatform } from "@/app/desktop-shell";
import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

// Only the platform field from Desktop's preload. No native capabilities.
Object.defineProperty(window, "lingerDesktop", {
  value: Object.freeze({ platform: "darwin" }),
});
const runtime = createTestTeamHubRuntime();
const sample = runtime.seed.tenantAgents[0]!;
// The real filter appears above six Agents. No server, accounts or files.
runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
  items: Array.from({ length: 7 }, (_, i) => ({
    ...sample,
    actor: { ...sample.actor, id: `agent-${i}`, display_name: `Helper ${i}` },
    agent_management_id: `mgmt-${i}`,
    created_by: runtime.seed.identity.actors[0],
  })),
}));

const views = ["export", "import"] as const;
const selector = views
  .map(
    (id) => `[role="group"] > button[data-testid="data-migration-tab-${id}"]`,
  )
  .join(",");
let presses = 0;
let viewClicks = 0;
let lastView: string | undefined;
let unexpected = false;
for (const type of ["click", "drop", "submit", "paste"]) {
  window.addEventListener(
    type,
    (event) => {
      if (type === "click" && event.target instanceof Element) {
        if (event.target.closest("#control")) return;
        const button = event.target.closest<HTMLElement>(selector);
        if (button) {
          viewClicks++;
          lastView = button.dataset.testid;
          return;
        }
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      unexpected = true;
    },
    true,
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    <TeamHubRuntimeProvider runtime={runtime}>
      <MemoryRouter initialEntries={["/t/tenant-northstar/settings/data"]}>
        <button id="control" type="button" onClick={() => presses++}>
          Control
        </button>
        <Routes>
          <Route
            path="/t/:tenantId/settings/data"
            element={<DataMigrationSettingsPage />}
          />
        </Routes>
      </MemoryRouter>
    </TeamHubRuntimeProvider>
  </QueryClientProvider>,
);

// Read back the page, including the mounted view, independently of native AX.
Object.assign(window, {
  matchesPage(active: string, focus: string, clicks: number, filtered = false) {
    const byId = (id: string) =>
      document.querySelector(`[data-testid="${id}"]`);
    const search = byId("export-agent-search") as HTMLInputElement | null;
    const rows = document.querySelectorAll(
      '[data-testid^="export-agent-row-"]',
    );
    const focused =
      focus === "control"
        ? document.getElementById("control")
        : focus === "search"
          ? search
          : byId(`data-migration-tab-${focus}`);
    if (
      desktopPlatform() !== "darwin" ||
      byId("data-migration-tab-import")?.matches('[role="tab"]')
    ) {
      throw new Error("Expected the macOS Desktop migration selector");
    }
    // A repeat has no route change. Wait for its actual click before
    // inspecting the page, even if the old state already looks correct.
    if (viewClicks < clicks) return null;
    return (
      !unexpected &&
      presses === (focus ? 1 : 0) &&
      viewClicks === clicks &&
      (!clicks || lastView === `data-migration-tab-${active}`) &&
      document.hasFocus() &&
      runtime.server.requests.every((request) => request.method === "GET") &&
      (!focus || (focused !== null && document.activeElement === focused)) &&
      document.querySelectorAll(selector).length === 2 &&
      views.every((id) => {
        const button = byId(`data-migration-tab-${id}`);
        return (
          button?.matches(selector) &&
          !button.matches("[role], [aria-pressed], [aria-selected]") &&
          button.getAttribute("aria-current") ===
            (id === active ? "page" : null) &&
          Boolean(byId(`agent-package-${id}-view`)) === (id === active)
        );
      }) &&
      (active !== "export" ||
        (search?.value === (filtered ? "zz-no-match" : "") &&
          rows.length === (filtered ? 0 : 7) &&
          Array.from(rows).every((row) => row.querySelector("input:checked"))))
    );
  },
});
