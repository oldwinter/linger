import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { ModelsPage } from "./local-models-page";
import { localModelsQueryKey, type LocalModel } from "./local-models-queries";
import {
  gb,
  labView,
  localModel,
  macView,
  modelView,
} from "./local-models-test-support";

const tenantId = "tenant-northstar";
const target = localModel({
  id: "target:Q4",
  name: "Target",
  pi_model: "localmodels-library/target",
  fit: "unified",
  memory_bytes: gb(46),
  pool: "unified",
  state: "idle",
});
const other = localModel({
  id: "other:Q4",
  name: "Other",
  pi_model: "localmodels-library/other",
  fit: "unified",
  memory_bytes: gb(2),
  pool: "unified",
  state: "loaded",
});

async function setup(needsMemory = true) {
  const runtime = createTestTeamHubRuntime();
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const mac = macView();
  const candidate = needsMemory ? target : { ...target, memory_bytes: gb(4) };
  mac.models = [mac.models[0]!, modelView(candidate), modelView(other)];
  const lab = labView();
  const computer = mac.computer.computer_id;
  runtime.seed.localComputers = [mac, lab].map(({ computer }) => ({
    ...runtime.seed.localComputers[0]!,
    ...computer,
  }));
  const views = new Map([
    [computer, mac],
    [lab.computer.computer_id, lab],
  ]);
  const switches: unknown[] = [];
  const actions: unknown[] = [];
  const path =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
  const source =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
  const status = {
    direct_pi: true,
    mode: "local",
    runtime: "pi",
    runtime_model: mac.models[0]!.model.pi_model,
  };
  runtime.server
    .on("GET", path, ({ params }) =>
      Response.json(views.get(params.computerId!)),
    )
    .on("POST", path, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("POST", `${path}/{modelId}/actions`, ({ params, body }) => {
      actions.push(body);
      return Response.json(
        {
          action: (body as { action: string }).action,
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    })
    .on("GET", source, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
        status,
      }),
    )
    .on("POST", source, ({ params, body }) => {
      switches.push({ computerId: params.computerId, body });
      return Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
        status,
      });
    });
  const route = "/t/tenant-northstar/settings/models?computer=";
  const router = createMemoryRouter(
    [{ path: "/t/:tenantId/settings/models", element: <ModelsPage /> }],
    { initialEntries: [route + computer] },
  );
  render(
    <StrictMode>
      <QueryClientProvider client={query}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Use Target" }));
  if (needsMemory) {
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
  }
  await waitFor(() => expect(actions).toHaveLength(1));
  const publish = async (state: LocalModel["state"]) => {
    const view = {
      ...mac,
      observed_at: "2026-11-13T10:10:00.000Z",
      models: [
        mac.models[0]!,
        modelView({ ...candidate, state }),
        modelView(other),
      ],
    };
    views.set(computer, view);
    await act(async () => {
      query.setQueryData(localModelsQueryKey(tenantId, computer), view);
    });
  };
  return {
    switches,
    publish,
    actions,
    computer,
    goToLab: () => router.navigate(route + lab.computer.computer_id),
  };
}

it.each([
  ["BYOK", true],
  ["Subscription", true],
  ["BYOK", false],
] as const)(
  "finishes one switch while viewing %s (make room %s)",
  async (tab, needsMemory) => {
    const { switches, publish, computer } = await setup(needsMemory);
    fireEvent.click(screen.getByRole("tab", { name: new RegExp(tab) }));
    expect(screen.queryByRole("region", { name: "Models" })).toBeNull();
    await publish("loading");
    expect(switches).toEqual([]);
    await publish("loaded");
    await waitFor(() =>
      expect(switches).toEqual([
        {
          computerId: computer,
          body: { mode: "local", local_model_id: target.id },
        },
      ]),
    );
    await publish("loaded");
    fireEvent.click(screen.getByRole("tab", { name: /Local model/u }));
    await screen.findByRole("region", { name: "Models" });
    expect(switches).toHaveLength(1);
  },
);

it("discards a switch on another Computer's late snapshot", async () => {
  const { switches, publish, goToLab } = await setup();
  await act(async () => {
    await goToLab();
  });
  fireEvent.click(
    await screen.findByRole("button", { name: "Use Qwen3 Coder 30B" }),
  );
  await waitFor(() => expect(switches).toHaveLength(1));
  await publish("loaded");
  expect(switches).toEqual([
    {
      computerId: "computer-lab",
      body: { mode: "local", local_model_id: "qwen3-coder-30b:Q4_K_M" },
    },
  ]);
});

it("cancels the handoff without stopping the load", async () => {
  const { switches, publish, actions } = await setup();
  await publish("loading");
  fireEvent.click(
    await screen.findByRole("button", { name: "Cancel switch to Target" }),
  );
  expect(actions).toHaveLength(1);
  await publish("loaded");
  expect(switches).toEqual([]);
});
