import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";

import { DataMigrationSettingsPage } from "@/features/settings/data-migration-settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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

const tabs = '[role="tablist"] > button[role="tab"]';
let presses = 0;
let unexpected = false;
for (const type of ["click", "drop", "submit", "paste"]) {
  window.addEventListener(
    type,
    (event) => {
      if (
        type === "click" &&
        event.target instanceof Element &&
        event.target.closest(`${tabs}, #control`)
      )
        return;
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
  matchesPage(active: string, focus: string, count: number, filtered = false) {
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
    return (
      !unexpected &&
      presses === count &&
      document.hasFocus() &&
      runtime.server.requests.every((request) => request.method === "GET") &&
      (!focus || (focused && document.activeElement === focused)) &&
      document.querySelectorAll(tabs).length === 2 &&
      ["export", "import"].every(
        (id) =>
          byId(`data-migration-tab-${id}`)?.getAttribute("aria-selected") ===
            String(id === active) &&
          Boolean(byId(`agent-package-${id}-view`)) === (id === active),
      ) &&
      (active !== "export" ||
        (search?.value === (filtered ? "zz-no-match" : "") &&
          rows.length === (filtered ? 0 : 7) &&
          Array.from(rows).every((row) => row.querySelector("input:checked"))))
    );
  },
});
