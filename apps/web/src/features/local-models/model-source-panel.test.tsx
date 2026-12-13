import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { tenantLocalModelsQueryKey } from "./local-models-queries";
import { activeSourceLabel, useModelSourceSwitch } from "./model-source-panel";
import {
  type ModelSourceStatus,
  type ModelSourceSwitchRequest,
  type ModelSourceView,
  modelSourceQueryKey,
} from "./model-source-queries";

const tenantId = "tenant-northstar";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function Harness({
  computerId,
  computerName,
  currentStatus,
  offline = false,
  onSwitched,
  requestBody,
}: {
  computerId: string;
  computerName: string;
  currentStatus?: ModelSourceStatus;
  offline?: boolean;
  onSwitched?: () => void;
  requestBody: ModelSourceSwitchRequest;
}) {
  const { feedback, switcher } = useModelSourceSwitch({
    computerId,
    computerName,
    currentStatus,
    offline,
    onSwitched,
    tenantId,
  });
  return (
    <div>
      <button onClick={() => switcher.request(requestBody)} type="button">
        Trigger switch
      </button>
      <output data-testid="pending">{switcher.pending?.mode ?? "idle"}</output>
      <output data-testid="failure">{switcher.failure ?? ""}</output>
      <output data-testid="revision">{switcher.saveRevision}</output>
      {feedback}
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe("useModelSourceSwitch hardening", () => {
  it("deduplicates same-tick double-submits and ignores offline clicks", async () => {
    const runtime = createTestTeamHubRuntime();
    const pendingResponse = deferred<Response>();
    let posts = 0;
    runtime.server.on("POST", modelSourcePath, () => {
      posts += 1;
      return pendingResponse.promise;
    });
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });

    const body: ModelSourceSwitchRequest = {
      mode: "subscription",
      runtime: "codex",
    };
    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            offline
            requestBody={body}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    // Offline clicks must never dispatch a request.
    fireEvent.click(screen.getByRole("button", { name: "Trigger switch" }));
    expect(posts).toBe(0);

    // Coming online: rapid double-click in the same tick fires only once.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            offline={false}
            requestBody={body}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    const switchButton = screen.getByRole("button", { name: "Trigger switch" });
    fireEvent.click(switchButton);
    fireEvent.click(switchButton);

    await waitFor(() => {
      expect(posts).toBe(1);
    });
    expect(screen.getByTestId("pending")).toHaveTextContent("subscription");

    const view: ModelSourceView = {
      computer_id: "comp-1",
      online: true,
      status: {
        byok: { configured: false, key_saved: false },
        mode: "subscription",
        runtime: "codex",
        runtime_model: "gpt-5",
      },
      updated_agent_count: 1,
      viewer_is_owner: true,
    };
    await act(async () => {
      pendingResponse.resolve(Response.json(view));
      await pendingResponse.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId("pending")).toHaveTextContent("idle");
      expect(screen.getByTestId("revision")).toHaveTextContent("1");
    });
  });

  it("ignores late responses from a previous computer and resets dialogs on computer switch", async () => {
    const runtime = createTestTeamHubRuntime();
    const firstSwitch = deferred<Response>();
    runtime.server.on("POST", modelSourcePath, () => firstSwitch.promise);
    const onSwitched = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });

    const body: ModelSourceSwitchRequest = {
      mode: "subscription",
      runtime: "codex",
    };
    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Mac A"
            onSwitched={onSwitched}
            requestBody={body}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger switch" }));
    expect(screen.getByTestId("pending")).toHaveTextContent("subscription");

    // Switch to a different Computer before comp-1 finishes.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-2"
            computerName="Mac B"
            onSwitched={onSwitched}
            requestBody={body}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(screen.getByTestId("pending")).toHaveTextContent("idle");

    const comp1View: ModelSourceView = {
      computer_id: "comp-1",
      online: true,
      status: {
        byok: { configured: false, key_saved: false },
        mode: "subscription",
        runtime: "codex",
        runtime_model: "gpt-5",
      },
      viewer_is_owner: true,
    };
    await act(async () => {
      firstSwitch.resolve(Response.json(comp1View));
      await firstSwitch.promise;
    });

    // comp-1's cache updates, but comp-2's UI feedback/revision stay untouched.
    await waitFor(() => {
      expect(
        queryClient.getQueryData(modelSourceQueryKey(tenantId, "comp-1")),
      ).toEqual(comp1View);
    });
    expect(onSwitched).not.toHaveBeenCalled();
    expect(screen.getByTestId("revision")).toHaveTextContent("0");
    expect(screen.getByTestId("failure")).toHaveTextContent("");
  });

  it("disables leave-subscription and busy-agent confirmations while offline and converges caches on error", async () => {
    const runtime = createTestTeamHubRuntime();
    let call = 0;
    runtime.server.on("POST", modelSourcePath, () => {
      call += 1;
      if (call === 1) {
        return Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details: [{ field: "agent", reason: "Researcher" }],
              message: "Agents have active runs.",
              request_id: "test-agent-has-active-runs",
            },
          },
          { status: 409 },
        );
      }
      return teamHubErrorResponse(502, "MODEL_SOURCE_FAILED");
    });
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const subscriptionStatus: ModelSourceStatus = {
      byok: { configured: false, key_saved: false },
      direct_pi: true,
      mode: "subscription",
      runtime: "claude",
      runtime_model: "claude-sonnet",
    };
    const localBody: ModelSourceSwitchRequest = {
      local_model_id: "qwen3-8b",
      mode: "local",
    };
    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            currentStatus={subscriptionStatus}
            offline={false}
            requestBody={localBody}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    // Opening leave-subscription confirmation dialog then going offline disables confirm.
    fireEvent.click(screen.getByRole("button", { name: "Trigger switch" }));
    const leaveConfirm = await screen.findByRole("button", {
      name: "Switch model source",
    });
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            currentStatus={subscriptionStatus}
            offline
            requestBody={localBody}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(leaveConfirm).toBeDisabled();

    // Come back online and confirm -> triggers AGENT_HAS_ACTIVE_RUNS dialog.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            currentStatus={subscriptionStatus}
            offline={false}
            requestBody={localBody}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(leaveConfirm).toBeEnabled();
    fireEvent.click(leaveConfirm);

    const terminateConfirm = await screen.findByRole("button", {
      name: "Terminate tasks & Switch",
    });
    // Going offline disables busy-agent termination confirmation.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            currentStatus={subscriptionStatus}
            offline
            requestBody={localBody}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(terminateConfirm).toBeDisabled();

    // Online again: confirm triggers MODEL_SOURCE_FAILED and converges all caches.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            currentStatus={subscriptionStatus}
            offline={false}
            requestBody={localBody}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    invalidateSpy.mockClear();
    fireEvent.click(terminateConfirm);

    await waitFor(() => {
      expect(screen.getByTestId("failure").textContent).not.toBe("");
    });
    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (args) => args[0]?.queryKey,
    );
    expect(invalidatedKeys).toEqual(
      expect.arrayContaining([
        modelSourceQueryKey(tenantId, "comp-1"),
        tenantLocalModelsQueryKey(tenantId),
        localComputersQueryKey(tenantId),
        tenantAgentsQueryKey(tenantId),
        tenantAgentAvailabilityQueryKey(tenantId),
        anotherMeQueryKey(tenantId),
      ]),
    );
  });

  it("renders switched, deferred, and skipped Agent counts and names in the post-submit banner", async () => {
    const runtime = createTestTeamHubRuntime();
    const view: ModelSourceView = {
      computer_id: "comp-1",
      deferred_agent_count: 1,
      deferred_agents: [
        {
          actor_id: "actor_busy",
          agent_id: "agent_busy",
          name: "Coder",
          pending_switch: {
            model: "gemini-4-neon",
            reasoning_effort: "xhigh",
            runtime: "antigravity",
          },
        },
      ],
      online: true,
      skipped_agent_count: 1,
      skipped_agents: [
        {
          actor_id: "actor_skip",
          agent_id: "agent_skip",
          name: "Reviewer",
        },
      ],
      status: {
        byok: { configured: false, key_saved: false },
        mode: "subscription",
        reasoning_effort: "xhigh",
        runtime: "antigravity",
        runtime_model: "gemini-4-neon",
      },
      terminated_run_count: 0,
      updated_agent_count: 2,
      viewer_is_owner: true,
    };
    runtime.server.on("POST", modelSourcePath, () => Response.json(view));

    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const body: ModelSourceSwitchRequest = {
      mode: "subscription",
      model: "gemini-4-neon",
      on_busy: "defer",
      reasoning_effort: "xhigh",
      runtime: "antigravity",
    };

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <Harness
            computerId="comp-1"
            computerName="Studio Mac"
            requestBody={body}
          />
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trigger switch" }));

    expect(
      await screen.findByText(/Subscription · Antigravity · gemini-4-neon/u),
    ).toBeVisible();
    expect(screen.getByText(/2 Agents were moved/u)).toBeVisible();
    expect(
      screen.getByText(
        /1 busy Agent queued for after its current turn \(Coder\)/u,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(/1 busy Agent skipped \(Reviewer\)/u),
    ).toBeVisible();
  });

  it("handles null byok and unknown or prototype runtime keys safely in activeSourceLabel (#720)", () => {
    const byokNullLabel = activeSourceLabel(
      {
        byok: null,
        mode: "byok",
        runtime: "claude",
        runtime_model: "",
      } as unknown as ModelSourceStatus,
      translate,
    );
    expect(byokNullLabel).toContain("Claude Code");

    const protoRuntimeLabel = activeSourceLabel(
      {
        byok: null,
        mode: "subscription",
        runtime: "toString",
        runtime_model: "",
      } as unknown as ModelSourceStatus,
      translate,
    );
    expect(protoRuntimeLabel).toContain("toString");
    expect(protoRuntimeLabel).not.toContain("function");
  });

  it("avoids duplicating the mode label when subscription runtime or byok model is null (#1157)", () => {
    const subNullLabel = activeSourceLabel(
      {
        byok: null,
        mode: "subscription",
        runtime: null,
        runtime_model: "",
      } as unknown as ModelSourceStatus,
      translate,
    );
    expect(subNullLabel).toBe("Subscription");

    const byokEmptyLabel = activeSourceLabel(
      {
        byok: null,
        mode: "byok",
        runtime: null,
        runtime_model: "",
      } as unknown as ModelSourceStatus,
      translate,
    );
    expect(byokEmptyLabel).toBe("BYOK");
  });
});
