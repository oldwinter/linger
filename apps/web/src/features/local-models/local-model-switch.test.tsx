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
import { applyTeamHubEventSignal } from "@/features/rooms/event-sync";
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

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

async function setup(needsMemory = true, race = false) {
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
  const key = localModelsQueryKey(tenantId, computer);
  const snapshot = (state: LocalModel["state"]) => ({
    ...mac,
    observed_at: "2026-11-13T10:10:00.000Z",
    models: [
      mac.models[0]!,
      modelView({ ...candidate, state }),
      modelView(other),
    ],
  });
  const previous = snapshot("loaded");
  const starting = snapshot("loading");
  const oldRead = gate();
  const accepted = gate();
  const freshRead = gate();
  const reads: unknown[] = [];
  const invalidate = () =>
    applyTeamHubEventSignal(query, {
      type: "resource.invalidated",
      hint: { resource: "local-models", tenant_id: tenantId, id: computer },
    });
  const switches: unknown[] = [];
  const actions: unknown[] = [];
  const path =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
  const source =
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
  const status = {
    direct_pi: false,
    mode: "local",
    runtime: "pi",
    runtime_model: mac.models[0]!.model.pi_model,
  };
  runtime.server
    .on("GET", path, async ({ params }) => {
      const view = views.get(params.computerId!);
      reads.push(view);
      if (view === previous) await oldRead.wait;
      if (view === starting) await freshRead.wait;
      return Response.json(view);
    })
    .on("POST", path, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("POST", `${path}/{modelId}/actions`, async ({ params, body }) => {
      actions.push(body);
      if (race) await accepted.wait;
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
  if (race) {
    await screen.findByRole("button", { name: "Use Target" });
    views.set(computer, previous);
    await invalidate();
    await waitFor(() => expect(reads).toContain(previous));
    views.set(computer, mac);
    await invalidate();
  }
  fireEvent.click(await screen.findByRole("button", { name: "Use Target" }));
  if (needsMemory) {
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop and start" }),
    );
  }
  await waitFor(() => expect(actions).toHaveLength(1));
  const publish = async (state: LocalModel["state"], available = true) => {
    const view = available
      ? snapshot(state)
      : {
          ...mac,
          available,
          models: [],
          pools: [],
          reason: { code: "TOOL_FAILED" as const },
        };
    views.set(computer, view);
    await act(async () => {
      query.setQueryData(localModelsQueryKey(tenantId, computer), view);
    });
  };
  async function finishLoad(ackFirst: boolean) {
    views.set(computer, starting);
    await invalidate();
    if (ackFirst) {
      accepted.release();
      await waitFor(() => expect(reads).toContain(starting));
      oldRead.release();
    } else {
      oldRead.release();
      await waitFor(() =>
        expect(
          query.getQueryData<typeof mac>(key)?.models[1]?.model.state,
        ).toBe("loaded"),
      );
      accepted.release();
      await waitFor(() => expect(reads).toContain(starting));
    }
    freshRead.release();
    await waitFor(() =>
      expect(query.getQueryData<typeof mac>(key)?.models[1]?.model.state).toBe(
        "loading",
      ),
    );
  }
  return {
    switches,
    finishLoad,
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

it.each([true, false])(
  "ignores a pre-load GET across tabs (202 first=%s)",
  async (ackFirst) => {
    const { switches, computer, finishLoad, publish } = await setup(true, true);
    fireEvent.click(screen.getByRole("tab", { name: /BYOK/ }));
    await finishLoad(ackFirst);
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
  },
);

it("keeps the switch through a temporary tool failure without reposting the load", async () => {
  const { switches, actions, publish } = await setup();
  await publish("loading");
  await publish("idle", false);
  expect(
    await screen.findByRole("button", { name: "Cancel switch to Target" }),
  ).toBeVisible();
  expect(switches).toEqual([]);
  await publish("loaded");
  await waitFor(() => expect(switches).toHaveLength(1));
  expect(actions).toHaveLength(1);
});

it("does not restore a cancelled switch when a late 202 arrives", async () => {
  const { switches, finishLoad, publish } = await setup(false, true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Cancel switch to Target" }),
  );
  await finishLoad(false);
  await publish("loaded");
  expect(switches).toEqual([]);
});

it("respects a newer choice on the same Computer when the old load finishes", async () => {
  const { switches, computer, publish } = await setup();
  await publish("loading");
  fireEvent.click(await screen.findByRole("button", { name: "Use Other" }));
  await waitFor(() => expect(switches).toHaveLength(1));
  await publish("loaded");
  expect(switches).toEqual([
    { computerId: computer, body: { mode: "local", local_model_id: other.id } },
  ]);
});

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
