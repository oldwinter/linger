import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act as reactAct,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import { labView, macView } from "./local-models-test-support";

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

function setup(views: LocalModelsView[], inventory?: InventoryComputer[]) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers =
    inventory ??
    views.map((view) => ({
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    }));
  const viewsById = Object.fromEntries(
    views.map((view) => [view.computer.computer_id, view]),
  );
  runtime.server
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
      }),
    )
    .on("GET", viewPath, ({ params }) => {
      const view = viewsById[params.computerId!];
      return view ?? teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND");
    })
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    );
  return { runtime };
}

function inventoryComputer(view: LocalModelsView): InventoryComputer {
  const template = createTestTeamHubRuntime().seed.localComputers[0]!;
  return {
    ...template,
    computer_id: view.computer.computer_id,
    display_name: view.computer.display_name,
    status: view.computer.status,
  };
}

async function renderPage(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  search = "",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(runtime.client, tenantId),
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={<p>Loading page</p>}>
            <ModelsPage />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
    ],
    { initialEntries: [`/t/${tenantId}/settings/models${search}`] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("LocalModelsPage subscription notice and read-only guard (#924)", () => {
  it("never leaks raw {runtime} placeholder in Subscription notice when runtime is missing or unmapped", async () => {
    const view = labView();
    const { runtime } = setup(
      [view],
      [{ ...inventoryComputer(view), runtimes: [] }],
    );
    runtime.server.on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        status: {
          byok: { configured: false, key_saved: false },
          mode: "subscription",
          runtime: "",
          runtime_model: "",
        },
        viewer_is_owner: true,
      }),
    );

    await renderPage(runtime);
    await screen.findByRole("tab", { name: /Subscription/u, selected: true });

    fireEvent.click(screen.getByRole("tab", { name: /Local model/u }));
    expect(
      await screen.findByText(
        /This computer currently uses Subscription mode\. You can switch back anytime from the Subscription tab\./u,
      ),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("{runtime}");

    fireEvent.click(screen.getByRole("tab", { name: "BYOK" }));
    expect(
      await screen.findByText(
        /This computer currently uses Subscription mode\. You can switch back anytime from the Subscription tab\./u,
      ),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("{runtime}");

    await reactAct(async () => {
      await setLanguage("zh-CN");
    });
    expect(
      screen.getByText(zhCN.localModels.subscriptionNoticeGeneric),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("{runtime}");
  });

  it("does not request owner-only multimodal status or compute mesh when viewing another member's computer", async () => {
    const multimodalRequests: string[] = [];
    const meshRequests: string[] = [];
    const { runtime } = setup([macView({ viewer_is_owner: false })]);
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-status",
        ({ params }) => {
          multimodalRequests.push(params.computerId!);
          return teamHubErrorResponse(
            403,
            "FORBIDDEN",
            "Owner access required.",
          );
        },
      )
      .on(
        "GET",
        "/v0/local-computers/{computerId}/compute-mesh",
        ({ params }) => {
          meshRequests.push(params.computerId!);
          return teamHubErrorResponse(
            403,
            "FORBIDDEN",
            "Owner access required.",
          );
        },
      );

    await renderPage(runtime, "?computer=computer-mac");
    await screen.findByRole("region", { name: "Models" });

    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(multimodalRequests).toEqual([]);
    expect(meshRequests).toEqual([]);
    expect(document.querySelector("[data-compute-mesh-section]")).toBeNull();
    expect(screen.queryByText(/Owner access required/i)).toBeNull();
  });
});
